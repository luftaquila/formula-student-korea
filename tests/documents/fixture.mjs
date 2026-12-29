import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import {
  startTestApp,
  makeAuthCookie,
  startServer,
  stopServer,
  setupTestEnv,
  TRUST_JWT,
} from '../helpers/test-utils.mjs';
import { createDocumentsApp } from '../../competition/modules/documents/index.mjs';

const require = createRequire(import.meta.resolve('../../competition/index.mjs'));
const express = require('express');
const archiver = require('archiver');

setupTestEnv();

const MOCK_USERS = [
  { email: 'student1@test.com', name: 'Student 1', role: 'student', active: 1 },
  { email: 'student2@test.com', name: 'Student 2', role: 'student', active: 1 },
  { email: 'official@test.com', name: 'Official', role: 'official', active: 1 },
  { email: 'documents-operator@test.com', name: 'Documents Operator', role: 'official', active: 1,
    permissions: ['documents.operate'] },
  { email: 'chief@test.com', name: 'Chief', role: 'chief', active: 1 },
  { email: 'admin@test.com', name: 'Admin', role: 'admin', active: 1 },
];

function createMockAuthServer() {
  const app = express();
  app.use(express.json());
  app.get('/api/internal/users', (req, res) => {
    res.json(MOCK_USERS.map((u, index) => ({ ...u, id: index + 1, role: u.role === "chief" ? "official" : u.role })));
  });
  app.get('/api/users/role/:email', (req, res) => {
    const user = MOCK_USERS.find(u => u.email === decodeURIComponent(req.params.email));
    if (!user) return res.status(404).json({ error: 'not found' });
    res.json({ role: user.role });
  });
  app.get('/api/users/access/:email', async (req, res) => {
    const user = MOCK_USERS.find(u => u.email === decodeURIComponent(req.params.email));
    if (!user || !user.active) return res.status(404).json({ error: 'not found' });
    const authoritative = await TRUST_JWT(user.email, user);
    res.json({
      id: MOCK_USERS.indexOf(user) + 1,
      realname: user.realname || "",
      role: authoritative.role,
      permissions: authoritative.permissions,
      accessRevision: authoritative.accessRevision,
    });
  });
  return app;
}

export const chiefCookie = makeAuthCookie({ email: 'chief@test.com', name: 'Chief', role: 'chief' });
export const adminCookie = makeAuthCookie({ email: 'admin@test.com', name: 'Admin', role: 'admin' });
export const studentCookie = makeAuthCookie({ email: 'student1@test.com', name: 'Student 1', role: 'student' });
export const student2Cookie = makeAuthCookie({ email: 'student2@test.com', name: 'Student 2', role: 'student' });
export const officialCookie = makeAuthCookie({ email: 'official@test.com', name: 'Official', role: 'official' });
export const documentsOperatorCookie = makeAuthCookie({
  email: 'documents-operator@test.com', name: 'Documents Operator', role: 'official',
  permissions: ['documents.operate'],
});
const teamsByYear = new Map([
  [2025, {
    1: { id: 1, num: 1, univ: '서울대', team: '팀A', type: 'EV', active: true },
    10: { id: 10, num: 10, univ: '고려대', team: '팀J', type: 'EV', active: true },
  }],
  [2026, {
    1: { id: 1, num: 1, univ: '서울대', team: '팀A', type: 'EV', active: true },
    3: { id: 3, num: 3, univ: '연세대', team: '팀C', type: 'EV', active: true },
  }],
  [2090, {
    991: { id: 991, num: 991, univ: 'Inactive Univ', team: 'Inactive Team', type: null, active: false },
    992: { id: 992, num: 992, univ: 'Other Inactive Univ', team: 'Other Inactive Team', type: null, active: false },
  }],
]);
export const teamStore = {
  moduleEntries: (year) => teamsByYear.get(Number(year)) ?? {},
  getById: (id) => Object.values(teamsByYear.get(2026) ?? {})
    .find((team) => team.id === Number(id))
    ?? Object.values(teamsByYear.get(2025) ?? {}).find((team) => team.id === Number(id))
    ?? Object.values(teamsByYear.get(2090) ?? {}).find((team) => team.id === Number(id))
    ?? null,
  getByNumber: (year, number) => teamsByYear.get(Number(year))?.[Number(number)] ?? null,
};

function archiveFactory(faults, ...args) {
  if (!faults.archive) return archiver(...args);
  const error = faults.archive;
  faults.archive = null;
  const handlers = new Map();
  return {
    on(event, handler) { handlers.set(event, handler); return this; },
    pipe() { return this; },
    append(stream, data) {
      stream.on("end", () => handlers.get("entry")?.(data));
      stream.resume();
      return this;
    },
    async finalize() {
      handlers.get('error')?.(error);
    },
  };
}

function makeMultipartBody(boundary, files) {
  const parts = [];
  for (const f of files) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${f.name}"\r\nContent-Type: ${f.type}\r\n\r\n`,
    ));
    parts.push(f.content);
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(parts);
}

async function uploadFile(baseUrl, sessionId, cookie, files) {
  const boundary = '----FormBoundary' + crypto.randomUUID();
  const body = makeMultipartBody(boundary, files);
  return fetch(`${baseUrl}/api/sessions/${sessionId}/submit`, {
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Cookie': cookie,
    },
    body,
  });
}

export async function startDocuments(options = {}) {
  const previous = process.env.AUTH_SERVER;
  const auth = await startServer(createMockAuthServer());
  process.env.AUTH_SERVER = auth.baseUrl;
  const faults = {};
  let app;
  async function close() {
    try {
      await app?.close();
    } finally {
      if (previous === undefined) delete process.env.AUTH_SERVER;
      else process.env.AUTH_SERVER = previous;
      await stopServer(auth.server);
    }
  }
  try {
    app = await startTestApp(createDocumentsApp, {
      teamStore,
      archiveFactory: (...args) => archiveFactory(faults, ...args),
      removeDirectory(dir) {
        if (dir === faults.removal) throw new Error('injected retained-file removal failure');
        fs.rmSync(dir, { recursive: true, force: true });
      },
      ...options,
    });
    return { ...app, faults, uploadFile: uploadFile.bind(null, app.baseUrl), close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function mapStudent(client, year = 2026) {
  const mapping = await client.post('/api/admin/student-teams', {
    body: { email: 'student1@test.com', team_num: 1, year }, cookie: chiefCookie,
  });
  assert.equal(mapping.status, 201);
}

export async function createSession(client, options = {}) {
  const response = await client.post('/api/admin/sessions', {
    cookie: chiefCookie,
    body: {
      name: 'Test Session', year: 2026, teams: [1],
      start_at: '2020-01-01T00:00', end_at: '2099-12-31T23:59', late_end_at: '',
      max_file_size: 10485760, allowed_extensions: 'pdf,docx', ...options,
    },
  });
  assert.equal(response.status, 201);
  return (await response.json()).id;
}

export async function submitPdf(app, sessionId) {
  const response = await app.uploadFile(sessionId, studentCookie, [
    { name: 'test.pdf', type: 'application/pdf', content: Buffer.from('test pdf') },
  ]);
  assert.equal(response.status, 200);
  return (await response.json()).id;
}
