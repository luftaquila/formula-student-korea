import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { interceptPrepare, startTestApp, TRUST_JWT } from '../helpers/test-utils.mjs';
import { createDocumentsApp } from '../../competition/modules/documents/index.mjs';
import {
  startDocuments,
  chiefCookie,
  studentCookie,
  student2Cookie,
  teamStore,
} from './fixture.mjs';

let fixture, client, db, uploadFile;

before(async () => {
  fixture = await startDocuments();
  ({ client, db, uploadFile } = fixture);
});

after(() => fixture?.close());

describe('Account-assignment notification auditing', () => {
  it('records missing INTERNAL_SECRET with recipient, year, and team context', async (t) => {
    // Don't depend on a previous request priming the Auth cache before removing the secret.
    const { db, client, service, close } = await startTestApp(createDocumentsApp, {
      teamStore, validateUser: TRUST_JWT, enableNotificationScheduler: false,
    });
    t.after(close);
    const email = 'notify-secret@test.invalid';
    const teamNum = 3;
    const sessionId = db.prepare(`
      INSERT INTO session (name, start_at, end_at, late_end_at, year, created_by)
      VALUES ('Test','2000-01-01','2099-01-01','',2026,'test')
    `).run().lastInsertRowid;
    db.prepare('INSERT INTO session_team (session_id, team_num) VALUES (?, ?)').run(sessionId, teamNum);
    const previousSecret = process.env.INTERNAL_SECRET;
    delete process.env.INTERNAL_SECRET;
    try {
      const response = await client.post('/api/admin/student-teams', {
        body: { email, team_num: teamNum, year: 2026 },
        cookie: chiefCookie,
      });
      assert.equal(response.status, 201, await response.text());
      await service.drain();
    } finally {
      process.env.INTERNAL_SECRET = previousSecret;
    }
    const warning = db.prepare(`
      SELECT detail FROM logs
      WHERE action = 'student_team.notify' AND level = 'warn' AND target = ?
      ORDER BY id DESC LIMIT 1
    `).get(email);
    assert.deepEqual(JSON.parse(warning.detail), {
      error: 'INTERNAL_SECRET not configured',
      reason: 'INTERNAL_SECRET not configured',
      phase: 'recipient_send',
      recipient: email,
      year: 2026,
      team_num: teamNum,
      team: { id: 3, year: 2026, number: 3, university: '연세대', name: '팀C', active: true },
      session_count: 1,
    });
  });
});

describe('TeamStore read failure auditing', () => {
  it('logs a structured warning before propagating an admin entry-list failure', async () => {
    const original = teamStore.moduleEntries;
    teamStore.moduleEntries = () => { throw new Error('injected team-store read failure'); };
    try {
      const res = await client.get('/api/admin/entries?year=2026', { cookie: chiefCookie });
      assert.equal(res.status, 500);
    } finally {
      teamStore.moduleEntries = original;
    }
    const log = db.prepare(`
      SELECT level, detail FROM logs
      WHERE module = 'documents' AND action = 'entry.admin_list'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.equal(log.level, 'warn');
    assert.deepEqual(JSON.parse(log.detail), {
      error: 'injected team-store read failure',
      year: 2026,
    });
  });
});

describe('Documents mutation database preflight auditing', () => {
  it('turns each throwing preflight into a persisted controlled failure', async (t) => {
    const { db: rawDb, client: isolated, close } = await startTestApp(createDocumentsApp, {
      teamStore, validateUser: TRUST_JWT, enableNotificationScheduler: false,
    });
    t.after(close);
    let failSql = null;
    interceptPrepare(t, rawDb, sql => {
      if (failSql && sql.includes(failSql)) throw new Error(`injected documents ${failSql} failure`);
    });

    failSql = 'SELECT * FROM session WHERE id = ?';
    const submission = await isolated.post('/api/sessions/1/submit', { body: {}, cookie: studentCookie });
    const update = await isolated.put('/api/admin/sessions/1', { body: {}, cookie: chiefCookie });
    const deletion = await isolated.delete('/api/admin/sessions/1', { cookie: chiefCookie });
    assert.deepEqual([submission.status, update.status, deletion.status], [500, 500, 500]);

    failSql = 'SELECT team_num FROM student_team WHERE email = ? AND year = ?';
    const mapping = await isolated.delete('/api/admin/student-teams/missing@test.invalid/2026', {
      cookie: chiefCookie,
    });
    assert.equal(mapping.status, 500);

    failSql = 'SELECT id FROM session WHERE year = ? ORDER BY id';
    const purge = await isolated.delete('/api/admin/years/2026/files', { cookie: chiefCookie });
    assert.equal(purge.status, 500);
    failSql = null;

    const warnings = rawDb.prepare(`
      SELECT action, detail FROM logs
      WHERE level = 'warn' AND action IN (
        'submission.create', 'session.update', 'session.delete',
        'student_team.delete', 'year.purge_files'
      ) ORDER BY id
    `).all();
    assert.deepEqual(warnings.map((row) => row.action), [
      'submission.create', 'session.update', 'session.delete',
      'student_team.delete', 'year.purge_files',
    ]);
    const details = warnings.map((row) => JSON.parse(row.detail));
    assert.deepEqual(details.map((detail) => detail.phase), [
      'submission_preflight', 'session_preflight', 'session_preflight',
      'mapping_preflight', 'year_purge_preflight',
    ]);
    assert.ok(details.every((detail) => detail.error.startsWith('injected documents ')));
  });
});

describe('Inactive entries remain fully available in Documents', () => {
  const year = 2090;
  const num = 991;

  it('lists, assigns, targets, and accepts submissions for an inactive entry', async () => {
    const unmappedEntriesRes = await client.get(`/api/entries?year=${year}`, { cookie: student2Cookie });
    assert.equal(unmappedEntriesRes.status, 200);
    assert.deepEqual(await unmappedEntriesRes.json(), {}, 'an unmapped student cannot enumerate inactive entries');

    assert.equal(
      (await client.get(`/api/admin/entries?year=${year}`, { cookie: student2Cookie })).status,
      403,
      'the full inactive list requires chief access',
    );

    const adminEntries = await (await client.get(`/api/admin/entries?year=${year}`, { cookie: chiefCookie })).json();
    assert.equal(adminEntries[num].active, false);
    assert.equal(adminEntries[num + 1].active, false);

    const mapping = await client.post('/api/admin/student-teams', {
      body: { email: 'student2@test.com', team_num: num, year }, cookie: chiefCookie,
    });
    assert.equal(mapping.status, 201, 'inactive entries can be assigned to student accounts');

    const entries = await (await client.get(`/api/entries?year=${year}`, { cookie: student2Cookie })).json();
    assert.equal(entries[num].active, false);
    assert.equal(entries[num + 1], undefined, 'a student sees only the mapped inactive entry');

    const session = await client.post('/api/admin/sessions', {
      cookie: chiefCookie,
      body: {
        name: 'Inactive Entry Submission',
        notice: '',
        start_at: '2020-01-01T00:00:00.000Z',
        end_at: '2099-01-01T00:00:00.000Z',
        late_end_at: '',
        max_file_size: 1000,
        allowed_extensions: '',
        year,
        teams: [num],
      },
    });
    assert.equal(session.status, 201, 'inactive entries can be selected as session targets');
    const sessionId = (await session.json()).id;

    const studentView = await (await client.get('/api/sessions', { cookie: student2Cookie })).json();
    assert.equal(studentView.team.team_num, num);
    assert.ok(studentView.sessions.some((item) => item.id === sessionId));

    const upload = await uploadFile(sessionId, student2Cookie, [
      { name: 'inactive.txt', type: 'text/plain', content: Buffer.from('allowed') },
    ]);
    assert.equal(upload.status, 200, 'inactive entries can submit documents');

    const status = await (await client.get(`/api/admin/sessions/${sessionId}/status`, { cookie: chiefCookie })).json();
    assert.equal(status.status[0].team_num, num);
    assert.ok(status.status[0].submission);
    assert.equal(status.status[0].files[0].original_name, 'inactive.txt');
  });
});
