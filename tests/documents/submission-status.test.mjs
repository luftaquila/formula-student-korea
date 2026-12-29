import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TEST_SITE_ENV } from '../helpers/test-utils.mjs';
import {
  startDocuments,
  mapStudent,
  submitPdf,
  createSession,
  chiefCookie,
  studentCookie,
} from './fixture.mjs';

let fixture, sessionId, submissionId, baseUrl, client;

before(async () => {
  fixture = await startDocuments();
  ({ baseUrl, client } = fixture);
  await mapStudent(client);
  sessionId = await createSession(client);
  submissionId = await submitPdf(fixture, sessionId);
});

after(() => fixture?.close());

describe('Session status after submission', () => {
  it('GET /api/admin/sessions/:id/status shows submission and submissionCount', async () => {
    const res = await client.get(`/api/admin/sessions/${sessionId}/status`, { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.status[0].submission);
    assert.ok(data.status[0].submission.id);
    assert.ok(data.status[0].files.length > 0);
    assert.equal(typeof data.status[0].submissionCount, 'number');
    assert.ok(data.status[0].submissionCount >= 1, 'submissionCount should reflect total submissions');
  });
});

describe('Session detail after submission', () => {
  it('GET /api/sessions/:id shows submission for student', async () => {
    const res = await client.get(`/api/sessions/${sessionId}`, { cookie: studentCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.submission);
    assert.equal(data.submission.id, submissionId);
    assert.ok(data.files.length > 0);
  });
});

describe('GET /api/admin/years/:year/archive', () => {
  it('returns 400 for invalid year', async () => {
    const res = await fetch(`${baseUrl}/api/admin/years/abc/archive`, {
      headers: { 'Cookie': chiefCookie },
    });
    assert.equal(res.status, 400);
  });

  it('returns 404 for year with no sessions', async () => {
    const res = await fetch(`${baseUrl}/api/admin/years/2001/archive`, {
      headers: { 'Cookie': chiefCookie },
    });
    assert.equal(res.status, 404);
  });

  it('requires chief+ auth', async () => {
    const res = await fetch(`${baseUrl}/api/admin/years/2026/archive`, {
      headers: { 'Cookie': studentCookie },
    });
    assert.equal(res.status, 403);
  });

  it('returns zip file for year with submissions', async () => {
    const res = await fetch(`${baseUrl}/api/admin/years/2026/archive`, {
      headers: { 'Cookie': chiefCookie },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/zip');
    const disposition = res.headers.get('content-disposition');
    assert.ok(disposition.includes(`${TEST_SITE_ENV.SITE_SHORT_NAME}_2026_documents.zip`), 'should have correct filename');
    const buf = Buffer.from(await res.arrayBuffer());
    assert.ok(buf.length > 0, 'zip should not be empty');
    // Verify zip magic bytes (PK\x03\x04)
    assert.equal(buf[0], 0x50);
    assert.equal(buf[1], 0x4b);
  });

  it('returns 404 for purged year (no files)', async () => {
    await mapStudent(client, 2025);
    const id = await createSession(client, { name: 'Purged', year: 2025 });
    await submitPdf(fixture, id);
    const purge = await client.delete('/api/admin/years/2025/files', { cookie: chiefCookie });
    assert.equal(purge.status, 200);
    const res = await fetch(`${baseUrl}/api/admin/years/2025/archive`, {
      headers: { 'Cookie': chiefCookie },
    });
    assert.equal(res.status, 404);
  });
});
