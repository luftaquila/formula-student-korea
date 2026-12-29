import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  startDocuments,
  mapStudent,
  submitPdf,
  createSession,
  chiefCookie,
  adminCookie,
  studentCookie,
  student2Cookie,
} from './fixture.mjs';

let fixture, sessionId, submissionId, fileId, baseUrl, client, db, uploadsDir, uploadFile;

before(async () => {
  fixture = await startDocuments();
  ({ baseUrl, client, db, uploadsDir, uploadFile } = fixture);
  await mapStudent(client);
  sessionId = await createSession(client);
  submissionId = await submitPdf(fixture, sessionId);
  fileId = db.prepare('SELECT id FROM submission_file WHERE submission_id = ?').get(submissionId).id;
});

after(() => fixture?.close());

describe('File download (student)', () => {
  it('GET /api/submissions/:subId/files/:fileId serves PDF inline', async () => {
    const res = await fetch(`${baseUrl}/api/submissions/${submissionId}/files/${fileId}`, {
      headers: { 'Cookie': studentCookie },
    });
    assert.equal(res.status, 200);
    const disposition = res.headers.get('content-disposition');
    assert.ok(disposition);
    assert.ok(disposition.includes('inline'), 'PDF should be inline');
    assert.equal(res.headers.get('content-type'), 'application/pdf');
  });

  it('GET /api/submissions/:subId/files/:fileId 403 for wrong team', async () => {
    const res = await fetch(`${baseUrl}/api/submissions/${submissionId}/files/${fileId}`, {
      headers: { 'Cookie': student2Cookie },
    });
    assert.equal(res.status, 403);
  });

  it('GET /api/submissions/:subId/files/:fileId 404 for non-existent submission', async () => {
    const res = await fetch(`${baseUrl}/api/submissions/99999/files/${fileId}`, {
      headers: { 'Cookie': studentCookie },
    });
    assert.equal(res.status, 404);
  });

  it('GET /api/submissions/:subId/files/:fileId 404 for non-existent file', async () => {
    const res = await fetch(`${baseUrl}/api/submissions/${submissionId}/files/99999`, {
      headers: { 'Cookie': studentCookie },
    });
    assert.equal(res.status, 404);
  });
});

describe('Submission zip download (student)', () => {
  it('GET /api/submissions/:subId/zip serves a zip for own team', async () => {
    const res = await fetch(`${baseUrl}/api/submissions/${submissionId}/zip`, {
      headers: { 'Cookie': studentCookie },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/zip');
    const disposition = res.headers.get('content-disposition');
    assert.ok(disposition.includes('attachment'), 'zip should be attachment');
    assert.ok(disposition.includes('.zip'), 'filename should end with .zip');
    const buf = Buffer.from(await res.arrayBuffer());
    assert.ok(buf.length > 0, 'zip body should not be empty');
    assert.equal(buf.subarray(0, 2).toString('latin1'), 'PK', 'body should be a zip archive');
  });

  it('GET /api/submissions/:subId/zip 403 for wrong team', async () => {
    const res = await fetch(`${baseUrl}/api/submissions/${submissionId}/zip`, {
      headers: { 'Cookie': student2Cookie },
    });
    assert.equal(res.status, 403);
  });

  it('GET /api/submissions/:subId/zip 404 for non-existent submission', async () => {
    const res = await fetch(`${baseUrl}/api/submissions/99999/zip`, {
      headers: { 'Cookie': studentCookie },
    });
    assert.equal(res.status, 404);
  });
});

describe('Zip entry name sanitization (zip-slip)', () => {
  it('sanitizes path separators in original filenames inside the zip', async () => {
    // 격리된 세션에서 경로 순회 문자가 든 파일명을 업로드
    const sessionRes = await client.post('/api/admin/sessions', {
      body: {
        name: 'ZipSlip Session',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        late_end_at: '',
        max_file_size: 10485760,
        year: 2026,
        teams: [1],
        allowed_extensions: 'pdf',
      },
      cookie: chiefCookie,
    });
    assert.equal(sessionRes.status, 201);
    const { id: slipSessionId } = await sessionRes.json();

    const up = await uploadFile(slipSessionId, studentCookie, [
      { name: '../../../evil.pdf', type: 'application/pdf', content: Buffer.from('malicious') },
    ]);
    assert.equal(up.status, 200);
    const sub = await up.json();

    // 1차 방어: busboy(preservePath:false)가 업로드 시점에 경로를 제거한다
    const fileRow = db.prepare('SELECT original_name FROM submission_file WHERE submission_id = ?').get(sub.id);
    assert.ok(!fileRow.original_name.includes('/') && !fileRow.original_name.includes('\\'),
      'stored original_name must not contain path separators');

    // 2차 방어(sanitize)를 실제로 exercise한다: busboy를 우회해 DB에 경로 구분자·금지
    // 문자가 든 이름을 직접 심는다 (손상/레거시 행 시나리오). 이렇게 해야 아카이브
    // 빌더의 sanitize()가 no-op이 아니라 진짜로 치환하는지 검증된다.
    db.prepare('UPDATE submission_file SET original_name = ? WHERE submission_id = ?')
      .run('../../../evil:*.pdf', sub.id);

    const res = await fetch(`${baseUrl}/api/submissions/${sub.id}/zip`, {
      headers: { 'Cookie': studentCookie },
    });
    assert.equal(res.status, 200);
    // zip 로컬 파일 헤더에 엔트리명이 평문으로 들어가므로 바이트 검색으로 검증.
    // sanitize('../../../evil:*.pdf') === '.._.._.._evil__.pdf'
    const body = Buffer.from(await res.arrayBuffer()).toString('latin1');
    assert.ok(!body.includes('../../../evil'), 'zip must not contain raw traversal entry name');
    assert.ok(body.includes('.._.._.._evil__.pdf'), 'zip must contain the sanitized entry name');
  });
});

describe('File download (admin)', () => {
  it('GET /api/admin/submissions/:subId/files/:fileId serves PDF inline', async () => {
    const res = await fetch(`${baseUrl}/api/admin/submissions/${submissionId}/files/${fileId}`, {
      headers: { 'Cookie': adminCookie },
    });
    assert.equal(res.status, 200);
    const disposition = res.headers.get('content-disposition');
    assert.ok(disposition);
    assert.ok(disposition.includes('inline'), 'PDF should be inline');
    assert.equal(res.headers.get('content-type'), 'application/pdf');
  });

  it('GET /api/admin/submissions/:subId/files/:fileId detects and persists CP949 Korean text', async () => {
    const sub = db.prepare('SELECT session_id, team_num, storage_dir FROM submission WHERE id = ?').get(submissionId);
    const storedName = `${crypto.randomUUID()}.txt`;
    const originalName = '한글-CP949.txt';
    const content = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]); // "한글" in CP949
    const dir = path.join(uploadsDir, sub.storage_dir);
    const filePath = path.join(dir, storedName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, content);
    const inserted = db.prepare(`
      INSERT INTO submission_file (submission_id, original_name, stored_name, size, mime_type)
      VALUES (?, ?, ?, ?, 'text/plain')
    `).run(submissionId, originalName, storedName, content.length);

    try {
      const res = await fetch(`${baseUrl}/api/admin/submissions/${submissionId}/files/${inserted.lastInsertRowid}`, {
        headers: { 'Cookie': adminCookie },
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-disposition'), /inline/);
      assert.equal(res.headers.get('content-type'), 'text/plain; charset=euc-kr');
      const body = Buffer.from(await res.arrayBuffer());
      assert.equal(new TextDecoder('euc-kr').decode(body), '한글');
      const stored = db.prepare('SELECT text_charset FROM submission_file WHERE id = ?').get(inserted.lastInsertRowid);
      assert.equal(stored.text_charset, 'euc-kr', 'detected charset should be persisted');

      const rangeRes = await fetch(`${baseUrl}/api/admin/submissions/${submissionId}/files/${inserted.lastInsertRowid}`, {
        headers: { 'Cookie': adminCookie, 'Range': 'bytes=0-0' },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get('content-type'), 'text/plain; charset=euc-kr');
    } finally {
      db.prepare('DELETE FROM submission_file WHERE id = ?').run(inserted.lastInsertRowid);
      fs.rmSync(filePath, { force: true });
    }
  });

  it('GET /api/admin/submissions/:subId/files/:fileId forces attachment for non-previewable type', async () => {
    const fileContent = Buffer.from('docx test content');
    const upRes = await uploadFile(sessionId, studentCookie, [
      { name: 'sample.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', content: fileContent },
    ]);
    assert.equal(upRes.status, 200);
    const subData = await upRes.json();
    const newFile = db.prepare('SELECT id FROM submission_file WHERE submission_id = ? ORDER BY id DESC LIMIT 1').get(subData.id);

    const res = await fetch(`${baseUrl}/api/admin/submissions/${subData.id}/files/${newFile.id}`, {
      headers: { 'Cookie': adminCookie },
    });
    assert.equal(res.status, 200);
    const disposition = res.headers.get('content-disposition');
    assert.ok(disposition.includes('attachment'), 'docx should be attachment');
  });

  it('GET /api/admin/submissions/:subId/files/:fileId 404 for non-existent submission', async () => {
    const res = await fetch(`${baseUrl}/api/admin/submissions/99999/files/${fileId}`, {
      headers: { 'Cookie': adminCookie },
    });
    assert.equal(res.status, 404);
  });

  it('GET /api/admin/submissions/:subId/files/:fileId 404 for non-existent file', async () => {
    const res = await fetch(`${baseUrl}/api/admin/submissions/${submissionId}/files/99999`, {
      headers: { 'Cookie': adminCookie },
    });
    assert.equal(res.status, 404);
  });
});

describe('Download logging (Range dedup)', () => {
  let rangeSubId, rangeFileId;

  before(async () => {
    const sessionRes = await client.post('/api/admin/sessions', {
      cookie: chiefCookie,
      body: {
        name: 'Range Dedup Test',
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
    const up = await uploadFile(id, studentCookie, [
      { name: 'ranged.pdf', type: 'application/pdf', content: Buffer.alloc(4096, 'a') },
    ]);
    assert.equal(up.status, 200);
    rangeSubId = (await up.json()).id;
    rangeFileId = db.prepare('SELECT id FROM submission_file WHERE submission_id = ? LIMIT 1').get(rangeSubId).id;
  });

  for (const variant of [
    { label: 'student', action: 'file.download', path: () => `/api/submissions/${rangeSubId}/files/${rangeFileId}`, cookie: () => studentCookie },
    { label: 'admin', action: 'file.admin_download', path: () => `/api/admin/submissions/${rangeSubId}/files/${rangeFileId}`, cookie: () => adminCookie },
  ]) {
    it(`${variant.label}: logs once per download, not on each Range request`, async () => {
      const countLogs = () => db.prepare(
        `SELECT COUNT(*) AS c FROM logs WHERE action = ? AND detail LIKE '%ranged.pdf%'`,
      ).get(variant.action).c;
      const before = countLogs();

      // Initial request (no Range header) logs once.
      const full = await fetch(`${baseUrl}${variant.path()}`, { headers: { Cookie: variant.cookie() } });
      assert.equal(full.status, 200);
      await full.arrayBuffer();
      assert.equal(countLogs(), before + 1, 'initial download should log once');

      // A Range continuation (start > 0) is served as 206 and must NOT log again.
      const partial = await fetch(`${baseUrl}${variant.path()}`, {
        headers: { Cookie: variant.cookie(), Range: 'bytes=10-20' },
      });
      assert.equal(partial.status, 206);
      await partial.arrayBuffer();
      assert.equal(countLogs(), before + 1, 'Range continuation must not log again');
    });
  }
});
