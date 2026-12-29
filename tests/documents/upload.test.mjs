import { describe, it, before, after } from 'node:test';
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
  student2Cookie,
  teamStore,
} from './fixture.mjs';

let fixture, sessionId, baseUrl, client, db, uploadsDir, uploadFile, faults;

before(async () => {
  fixture = await startDocuments();
  ({ baseUrl, client, db, uploadsDir, uploadFile, faults } = fixture);
  await mapStudent(client);
  sessionId = await createSession(client);
});

after(() => fixture?.close());

describe('File upload', () => {
  it('audits submission to a missing session', async () => {
    const missingId = 99992;
    const res = await client.post(`/api/sessions/${missingId}/submit`, {
      body: {}, cookie: studentCookie,
    });
    assert.equal(res.status, 404);
    const warning = db.prepare(`
      SELECT detail FROM logs
      WHERE action = 'submission.create' AND level = 'warn' AND target = ?
      ORDER BY id DESC LIMIT 1
    `).get(`session:${missingId}`);
    assert.deepEqual(JSON.parse(warning.detail), {
      error: 'session_not_found',
      reason: 'session_not_found',
      phase: 'submission_preflight',
      session_id: missingId,
    });
  });

  it('POST /api/sessions/:id/submit rejects multipart without files without persisting', async () => {
    const before = db.prepare(
      'SELECT COUNT(*) AS count FROM submission WHERE session_id = ? AND team_num = 1',
    ).get(sessionId).count;

    const res = await uploadFile(sessionId, studentCookie, []);

    assert.equal(res.status, 400);
    assert.equal(await res.text(), '파일을 선택하세요.');
    const after = db.prepare(
      'SELECT COUNT(*) AS count FROM submission WHERE session_id = ? AND team_num = 1',
    ).get(sessionId).count;
    assert.equal(after, before, 'an empty multipart request must not create a submission');
  });

  it('uses a stored stable team ID without an unnecessary canonical lookup', async () => {
    const columns = db.prepare('PRAGMA table_info(student_team)').all();
    if (!columns.some((column) => column.name === 'team_id')) {
      db.exec('ALTER TABLE student_team ADD COLUMN team_id INTEGER');
    }
    db.prepare('UPDATE student_team SET team_id = 1 WHERE email = ? AND year = 2026')
      .run('student1@test.com');
    const originalLookup = teamStore.getByNumber;
    teamStore.getByNumber = () => { throw new Error('canonical lookup must not run'); };
    try {
      const res = await uploadFile(sessionId, studentCookie, [
        { name: 'stable-id.pdf', type: 'application/pdf', content: Buffer.from('stable') },
      ]);
      assert.equal(res.status, 200, await res.text());
    } finally {
      teamStore.getByNumber = originalLookup;
    }
  });

  it('logs a controlled failure when the required canonical-team fallback throws', async () => {
    db.prepare('UPDATE student_team SET team_id = NULL WHERE email = ? AND year = 2026')
      .run('student1@test.com');
    const originalLookup = teamStore.getByNumber;
    teamStore.getByNumber = () => { throw new Error('injected canonical lookup failure'); };
    try {
      const res = await uploadFile(sessionId, studentCookie, [
        { name: 'lookup.pdf', type: 'application/pdf', content: Buffer.from('lookup') },
      ]);
      assert.equal(res.status, 500);
      assert.equal(await res.text(), '팀 기준 정보를 확인할 수 없습니다.');
      const log = db.prepare(`
        SELECT detail FROM logs
        WHERE action = 'submission.create' AND level = 'warn'
          AND detail LIKE '%canonical_team_lookup%'
        ORDER BY id DESC LIMIT 1
      `).get();
      assert.ok(log);
      assert.deepEqual(
        JSON.parse(log.detail),
        {
          error: 'injected canonical lookup failure',
          phase: 'canonical_team_lookup',
          session_id: sessionId,
          year: 2026,
          team_num: 1,
        },
      );
    } finally {
      teamStore.getByNumber = originalLookup;
      db.prepare('UPDATE student_team SET team_id = 1 WHERE email = ? AND year = 2026')
        .run('student1@test.com');
    }
  });

  it('rejects malformed multipart before creating a temporary directory and audits it', async () => {
    const before = fs.readdirSync(path.join(uploadsDir, '_tmp')).sort();
    const res = await fetch(`${baseUrl}/api/sessions/${sessionId}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': studentCookie },
      body: '{}',
    });
    assert.equal(res.status, 400);
    assert.equal(await res.text(), '올바른 multipart 업로드 요청이 아닙니다.');
    assert.deepEqual(fs.readdirSync(path.join(uploadsDir, '_tmp')).sort(), before);
    const log = db.prepare(`
      SELECT detail FROM logs
      WHERE action = 'submission.create' AND level = 'warn'
        AND detail LIKE '%multipart_init%'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.ok(log);
    assert.equal(JSON.parse(log.detail).phase, 'multipart_init');
  });

  it('POST /api/sessions/:id/submit uploads file', async () => {
    const fileContent = Buffer.from('test file content for pdf');
    const res = await uploadFile(sessionId, studentCookie, [
      { name: 'test.pdf', type: 'application/pdf', content: fileContent },
    ]);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.id);
    assert.ok(data.submitted_at);
    const stored = db.prepare("SELECT team_id, storage_dir FROM submission WHERE id = ?").get(data.id);
    assert.equal(stored.team_id, 1);
    assert.match(stored.storage_dir, new RegExp(`^${sessionId}/team-${stored.team_id}/`));
  });

  it('batches MIME mismatch warnings into one submission log', async () => {
    const beforeId = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM logs').get().id;
    const res = await uploadFile(sessionId, studentCookie, [
      { name: 'first.pdf', type: 'text/plain', content: Buffer.from('first') },
      { name: 'second.pdf', type: 'application/octet-stream', content: Buffer.from('second') },
    ]);
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok((await res.json()).id);

    const rows = db.prepare(`
      SELECT actor_email, detail FROM logs
      WHERE id > ? AND action = 'submission.create' AND level = 'warn'
        AND detail LIKE '%mime_mismatch%'
      ORDER BY id
    `).all(beforeId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor_email, 'student1@test.com');
    const detail = JSON.parse(rows[0].detail);
    assert.equal(detail.total, 2);
    assert.deepEqual(detail.files.map((file) => file.filename), ['first.pdf', 'second.pdf']);
  });

  it('POST /api/sessions/:id/submit rejects wrong extension', async () => {
    // Session has allowed_extensions: 'pdf,docx'
    const fileContent = Buffer.from('test exe content');
    const res = await uploadFile(sessionId, studentCookie, [
      { name: 'test.exe', type: 'application/octet-stream', content: fileContent },
    ]);
    assert.equal(res.status, 400);

    // rejection must be logged (CONTRIBUTING.md logging policy)
    const log = db.prepare(
      "SELECT * FROM logs WHERE action = 'submission.create' AND level = 'warn' AND detail LIKE '%invalid_extension%' ORDER BY id DESC LIMIT 1",
    ).get();
    assert.ok(log, 'extension rejection should be logged');
    assert.match(log.detail, /test\.exe/);
  });

  it('POST /api/sessions/:id/submit allows docx extension', async () => {
    const fileContent = Buffer.from('test docx content');
    const res = await uploadFile(sessionId, studentCookie, [
      { name: 'test.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', content: fileContent },
    ]);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.id);
  });

  it('preserves retained metadata and files when old-submission deletion fails', async () => {
    const sessionRes = await client.post('/api/admin/sessions', {
      body: {
        name: 'Retention Delete Failure',
        start_at: '2020-01-01T00:00', end_at: '2030-12-31T23:59', late_end_at: '',
        max_file_size: 10485760, year: 2026, teams: [1], allowed_extensions: 'pdf',
      },
      cookie: chiefCookie,
    });
    assert.equal(sessionRes.status, 201);
    const { id: retentionSessionId } = await sessionRes.json();
    try {
      for (const label of ['first', 'second']) {
        const uploaded = await uploadFile(retentionSessionId, studentCookie, [
          { name: `${label}.pdf`, type: 'application/pdf', content: Buffer.from(label) },
        ]);
        assert.equal(uploaded.status, 200);
      }
      const oldest = db.prepare(`
        SELECT s.id, s.storage_dir, f.stored_name
        FROM submission s JOIN submission_file f ON f.submission_id = s.id
        WHERE s.session_id = ? ORDER BY s.id LIMIT 1
      `).get(retentionSessionId);
      const oldestFile = path.join(uploadsDir, oldest.storage_dir, oldest.stored_name);
      assert.equal(fs.existsSync(oldestFile), true);
      db.exec(`CREATE TRIGGER reject_retention_delete
        BEFORE DELETE ON submission
        WHEN OLD.id = ${Number(oldest.id)}
        BEGIN SELECT RAISE(ABORT, 'injected retention delete failure'); END`);

      const third = await uploadFile(retentionSessionId, studentCookie, [
        { name: 'third.pdf', type: 'application/pdf', content: Buffer.from('third') },
      ]);
      assert.equal(third.status, 200, await third.text());
      assert.ok(db.prepare('SELECT id FROM submission WHERE id = ?').get(oldest.id));
      assert.equal(fs.existsSync(oldestFile), true);
      const log = db.prepare(`
        SELECT detail FROM logs
        WHERE action = 'submission.retention_cleanup' AND level = 'warn'
        ORDER BY id DESC LIMIT 1
      `).get();
      assert.ok(log);
      assert.deepEqual(JSON.parse(log.detail), {
        error: 'injected retention delete failure',
        submission_id: oldest.id,
        storage_dir: oldest.storage_dir,
        file_preserved: true,
      });
    } finally {
      db.exec('DROP TRIGGER IF EXISTS reject_retention_delete');
      db.prepare('DELETE FROM session WHERE id = ?').run(retentionSessionId);
      fs.rmSync(path.join(uploadsDir, String(retentionSessionId)), { recursive: true, force: true });
    }
  });

  it('records retention file deletion as failed when the directory remains on disk', async () => {
    const sessionRes = await client.post('/api/admin/sessions', {
      body: {
        name: 'Retention File Failure',
        start_at: '2020-01-01T00:00', end_at: '2030-12-31T23:59', late_end_at: '',
        max_file_size: 10485760, year: 2026, teams: [1], allowed_extensions: 'pdf',
      },
      cookie: chiefCookie,
    });
    assert.equal(sessionRes.status, 201);
    const { id: retentionSessionId } = await sessionRes.json();
    try {
      for (const label of ['first', 'second']) {
        const uploaded = await uploadFile(retentionSessionId, studentCookie, [
          { name: `${label}.pdf`, type: 'application/pdf', content: Buffer.from(label) },
        ]);
        assert.equal(uploaded.status, 200);
      }
      const oldest = db.prepare(`
        SELECT id, storage_dir FROM submission
        WHERE session_id = ? ORDER BY id LIMIT 1
      `).get(retentionSessionId);
      faults.removal = path.join(uploadsDir, oldest.storage_dir);

      const third = await uploadFile(retentionSessionId, studentCookie, [
        { name: 'third.pdf', type: 'application/pdf', content: Buffer.from('third') },
      ]);
      assert.equal(third.status, 200, await third.text());
      assert.equal(db.prepare('SELECT id FROM submission WHERE id = ?').get(oldest.id), undefined);
      assert.equal(fs.existsSync(faults.removal), true);

      const warning = db.prepare(`
        SELECT detail FROM logs
        WHERE action = 'submission.retention_cleanup' AND level = 'warn'
        ORDER BY id DESC LIMIT 1
      `).get();
      assert.deepEqual(JSON.parse(warning.detail), {
        submission_id: oldest.id,
        storage_dir: oldest.storage_dir,
        metadata_deleted: true,
        file_removed: false,
        error: 'injected retained-file removal failure',
      });
      assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM logs
        WHERE action = 'submission.retention_cleanup' AND level = 'info'
          AND detail LIKE ?
      `).get(`%\"submission_id\":${oldest.id}%`).count, 0);
    } finally {
      faults.removal = null;
      db.prepare('DELETE FROM session WHERE id = ?').run(retentionSessionId);
      fs.rmSync(path.join(uploadsDir, String(retentionSessionId)), { recursive: true, force: true });
    }
  });

  it('POST /api/sessions/:id/submit applies the BOM, UTF-8-first, and CP949 fallback policy', async () => {
    const sessionRes = await client.post('/api/admin/sessions', {
      body: {
        name: 'Text Encoding Session',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        late_end_at: '',
        max_file_size: 10485760,
        year: 2026,
        teams: [1],
        allowed_extensions: 'txt',
      },
      cookie: chiefCookie,
    });
    assert.equal(sessionRes.status, 201);
    const { id: textSessionId } = await sessionRes.json();

    try {
      const utf8Text = '¯ 25°C, ±0.1 mm, 10 µm, café';
      const cases = [
        {
          name: 'utf8-valid-first',
          charset: 'utf-8',
          content: Buffer.from(utf8Text, 'utf8'),
        },
        { name: 'cp949-invalid-utf8', charset: 'euc-kr', content: Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]) },
        { name: 'utf8-bom', charset: 'utf-8', content: Buffer.from([0xef, 0xbb, 0xbf, 0x41]) },
        { name: 'utf16le-bom', charset: 'utf-16le', content: Buffer.from([0xff, 0xfe, 0x41, 0x00]) },
        { name: 'utf16be-bom', charset: 'utf-16be', content: Buffer.from([0xfe, 0xff, 0x00, 0x41]) },
      ];

      const res = await uploadFile(textSessionId, studentCookie, cases.map((encodingCase) => ({
        name: `${encodingCase.name}.txt`,
        type: 'text/plain',
        content: encodingCase.content,
      })));
      assert.equal(res.status, 200);
      const data = await res.json();
      const files = db.prepare(
        'SELECT id, original_name, text_charset FROM submission_file WHERE submission_id = ?',
      ).all(data.id);
      assert.deepEqual(
        Object.fromEntries(files.map((file) => [file.original_name, file.text_charset])),
        Object.fromEntries(cases.map((encodingCase) => [`${encodingCase.name}.txt`, encodingCase.charset])),
      );

      const utf8Case = cases[0];
      const utf8File = files.find((file) => file.original_name === `${utf8Case.name}.txt`);
      const previewRes = await fetch(`${baseUrl}/api/admin/submissions/${data.id}/files/${utf8File.id}`, {
        headers: { 'Cookie': adminCookie },
      });
      assert.equal(previewRes.status, 200);
      assert.equal(previewRes.headers.get('content-type'), 'text/plain; charset=utf-8');
      assert.equal(await previewRes.text(), utf8Text);
    } finally {
      await client.delete(`/api/admin/sessions/${textSessionId}`, { cookie: chiefCookie });
    }
  });

  it('POST /api/sessions/:id/submit 403 if not target team', async () => {
    const fileContent = Buffer.from('unauthorized content');
    const res = await uploadFile(sessionId, student2Cookie, [
      { name: 'test.pdf', type: 'application/pdf', content: fileContent },
    ]);
    assert.equal(res.status, 403);
  });

  it('POST /api/sessions/:id/submit keeps previous submission (2-set retention)', async () => {
    const prevSubId = await submitPdf(fixture, sessionId);
    const fileContent = Buffer.from('replacement file content');
    const res = await uploadFile(sessionId, studentCookie, [
      { name: 'replacement.pdf', type: 'application/pdf', content: fileContent },
    ]);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.id);
    assert.notEqual(data.id, prevSubId);

    // Previous submission should still exist (2-set retention)
    const prevSub = db.prepare('SELECT * FROM submission WHERE id = ?').get(prevSubId);
    assert.ok(prevSub, 'previous submission should be kept');
  });

  it('POST /api/sessions/:id/submit accepts uppercase extension (.PDF matches .pdf)', async () => {
    // Create a session allowing only pdf
    const sessionRes = await client.post('/api/admin/sessions', {
      cookie: chiefCookie,
      body: {
        name: 'Case Test',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        late_end_at: '',
        max_file_size: 52428800,
        year: 2026,
        teams: [1],
        allowed_extensions: 'pdf',
      },
    });
    const { id } = await sessionRes.json();

    // Upload with .PDF extension (uppercase)
    // The code does ext.toLowerCase(), so .PDF should match .pdf
    const fileContent = Buffer.from('uppercase extension pdf content');
    const res = await uploadFile(id, studentCookie, [
      { name: 'TEST.PDF', type: 'application/pdf', content: fileContent },
    ]);
    assert.equal(res.status, 200);

    // Cleanup
    await client.delete(`/api/admin/sessions/${id}`, { cookie: chiefCookie });
  });

  it('POST /api/sessions/:id/submit rejects if before start_at', async () => {
    // Create a session that starts in the far future
    const futureRes = await client.post('/api/admin/sessions', {
      body: {
        name: 'Future Session',
        start_at: '2099-01-01T00:00',
        end_at: '2099-12-31T23:59',
        year: 2026,
        teams: [1],
      },
      cookie: chiefCookie,
    });
    const { id: futureId } = await futureRes.json();

    const fileContent = Buffer.from('too early');
    const res = await uploadFile(futureId, studentCookie, [
      { name: 'test.pdf', type: 'application/pdf', content: fileContent },
    ]);
    assert.equal(res.status, 400);
    const warning = db.prepare(`
      SELECT detail FROM logs
      WHERE action = 'submission.create' AND level = 'warn' AND target = 'Future Session'
      ORDER BY id DESC LIMIT 1
    `).get();
    const detail = JSON.parse(warning.detail);
    assert.equal(detail.error, 'submission_not_open');
    assert.equal(detail.phase, 'submission_window');
    assert.equal(detail.session_id, futureId);
    assert.equal(detail.team_num, 1);

    // Cleanup
    await client.delete(`/api/admin/sessions/${futureId}`, { cookie: chiefCookie });
  });

  it('POST /api/sessions/:id/submit rejects if after late_end_at', async () => {
    // Create a session that ended in the past
    const pastRes = await client.post('/api/admin/sessions', {
      body: {
        name: 'Past Session',
        start_at: '2000-01-01T00:00',
        end_at: '2000-06-01T00:00',
        late_end_at: '2000-07-01T00:00',
        year: 2026,
        teams: [1],
      },
      cookie: chiefCookie,
    });
    const { id: pastId } = await pastRes.json();

    const fileContent = Buffer.from('too late');
    const res = await uploadFile(pastId, studentCookie, [
      { name: 'test.pdf', type: 'application/pdf', content: fileContent },
    ]);
    assert.equal(res.status, 400);
    const warning = db.prepare(`
      SELECT detail FROM logs
      WHERE action = 'submission.create' AND level = 'warn' AND target = 'Past Session'
      ORDER BY id DESC LIMIT 1
    `).get();
    const detail = JSON.parse(warning.detail);
    assert.equal(detail.error, 'submission_closed');
    assert.equal(detail.phase, 'submission_window');
    assert.equal(detail.session_id, pastId);
    assert.equal(detail.team_num, 1);

    // Cleanup
    await client.delete(`/api/admin/sessions/${pastId}`, { cookie: chiefCookie });
  });
});
