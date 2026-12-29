import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApp, TEST_SECRET } from '../helpers/test-utils.mjs';
import { startAuth, adminCookie, officialCookie } from './fixture.mjs';
import { createJWT } from '../../shared/server/express-setup.mjs';

const applicantCookie = (email, name) =>
  `fsk_applicant=${createJWT({ email, name, applicant: true }, TEST_SECRET, 3600)}`;

async function openApplications(client) {
  const res = await client.patch('/api/applications/config', { body: { open: true }, cookie: adminCookie });
  assert.equal(res.status, 200);
}

describe('Account applications', () => {
  const fixture = useTestApp(startAuth, { perTest: true });

  async function submitApplication() {
    await openApplications(fixture.client);
    const cookie = applicantCookie('alice@example.com', 'Alice');
    const res = await fixture.client.post('/api/apply', {
      body: { realname: '앨리스', phone: '010-1111-2222', affiliation: '한국대 FSAE' },
      cookie,
    });
    assert.equal(res.status, 201);
    return cookie;
  }

  it('GET /api/apply/config is public and defaults to closed', async () => {
    const res = await fixture.client.get('/api/apply/config');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).open, false);
  });

  it('PATCH /api/applications/config requires admin (401 without cookie)', async () => {
    const res = await fixture.client.patch('/api/applications/config', { body: { open: true } });
    assert.equal(res.status, 401);
  });

  it('GET /api/applications rejects an official', async () => {
    const res = await fixture.client.get('/api/applications', { cookie: officialCookie });
    assert.equal(res.status, 403);
  });

  it('admin can open applications', async () => {
    await openApplications(fixture.client);
    assert.equal((await (await fixture.client.get('/api/apply/config')).json()).open, true);
  });

  it('GET /api/apply/me returns 401 without session or applicant cookie', async () => {
    const res = await fixture.client.get('/api/apply/me');
    assert.equal(res.status, 401);
  });

  it('GET /api/apply/me reports registered for a logged-in user', async () => {
    const res = await fixture.client.get('/api/apply/me', { cookie: adminCookie });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).registered, true);
  });

  it('GET /api/apply/me returns application:null for a new applicant', async () => {
    await openApplications(fixture.client);
    const res = await fixture.client.get('/api/apply/me', { cookie: applicantCookie('alice@example.com', 'Alice') });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.registered, false);
    assert.equal(data.application, null);
    assert.equal(data.applicationsOpen, true);
    assert.equal(data.email, 'alice@example.com');
  });

  it('POST /api/apply rejects missing required fields (400)', async () => {
    await openApplications(fixture.client);
    const res = await fixture.client.post('/api/apply', {
      body: { realname: 'Alice', phone: '', affiliation: 'KU' },
      cookie: applicantCookie('alice@example.com', 'Alice'),
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/apply creates an application', async () => {
    const c = await submitApplication();
    const me = await (await fixture.client.get('/api/apply/me', { cookie: c })).json();
    assert.ok(me.application);
    assert.equal(me.application.realname, '앨리스');
    assert.equal(me.application.affiliation, '한국대 FSAE');
  });

  it('POST /api/apply rejects a duplicate application (409)', async () => {
    await submitApplication();
    const res = await fixture.client.post('/api/apply', {
      body: { realname: 'A', phone: '010-0000-0000', affiliation: 'X' },
      cookie: applicantCookie('alice@example.com', 'Alice'),
    });
    assert.equal(res.status, 409);
  });

  it('PATCH /api/apply updates the application', async () => {
    const c = await submitApplication();
    const res = await fixture.client.patch('/api/apply', {
      body: { realname: '앨리스2', phone: '010-3333-4444', affiliation: '한국대 BAJA' },
      cookie: c,
    });
    assert.equal(res.status, 200);
    const me = await (await fixture.client.get('/api/apply/me', { cookie: c })).json();
    assert.equal(me.application.realname, '앨리스2');
    assert.equal(me.application.affiliation, '한국대 BAJA');
  });

  it('applicant cookie cannot access admin API /api/users (401)', async () => {
    const res = await fixture.client.get('/api/users', { cookie: applicantCookie('alice@example.com', 'Alice') });
    assert.equal(res.status, 401);
  });

  it('GET /api/applications lists pending applications (admin)', async () => {
    await submitApplication();
    const res = await fixture.client.get('/api/applications', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const apps = await res.json();
    assert.ok(apps.some((a) => a.email === 'alice@example.com'));
  });

  it('POST /api/applications/approve creates users (copying affiliation) and clears the application', async () => {
    await submitApplication();
    const apps = await (await fixture.client.get('/api/applications', { cookie: adminCookie })).json();
    const alice = apps.find((a) => a.email === 'alice@example.com');
    assert.ok(alice);
    const res = await fixture.client.post('/api/applications/approve', {
      body: { ids: [alice.id], role: 'student' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).added, 1);

    const users = await (await fixture.client.get('/api/users', { cookie: adminCookie })).json();
    const u = users.find((x) => x.email === 'alice@example.com');
    assert.ok(u);
    assert.equal(u.role, 'student');
    assert.equal(u.realname, '앨리스');
    assert.equal(u.affiliation, '한국대 FSAE');

    const apps2 = await (await fixture.client.get('/api/applications', { cookie: adminCookie })).json();
    assert.ok(!apps2.some((a) => a.email === 'alice@example.com'));
  });

  it('POST /api/applications/approve rejects an invalid role (400)', async () => {
    const res = await fixture.client.post('/api/applications/approve', {
      body: { ids: [9999], role: 'superuser' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/apply rejects an already-registered user (409) and logs the rejection', async () => {
    await openApplications(fixture.client);
    fixture.db.prepare("INSERT INTO users (email, role) VALUES ('alice@example.com', 'student')").run();
    const res = await fixture.client.post('/api/apply', {
      body: { realname: 'A', phone: '010-0000-0000', affiliation: 'X' },
      cookie: applicantCookie('alice@example.com', 'Alice'),
    });
    assert.equal(res.status, 409);

    // DB 기반 비즈니스 거절은 warn으로 관측 가능해야 한다(duplicate/closed와 동일).
    const row = fixture.db.prepare(
      "SELECT level, detail, target FROM logs WHERE action = 'applicant.apply' AND level = 'warn' ORDER BY id DESC LIMIT 1",
    ).get();
    assert.ok(row, 'the rejection must be logged');
    assert.match(row.detail, /already registered/);
    assert.equal(row.target, 'alice@example.com');
  });

  it('POST /api/apply is rejected when applications are closed (403) and logs the rejection', async () => {
    await fixture.client.patch('/api/applications/config', { body: { open: false }, cookie: adminCookie });
    const res = await fixture.client.post('/api/apply', {
      body: { realname: 'Bob', phone: '010-5555-6666', affiliation: 'Y' },
      cookie: applicantCookie('bob@example.com', 'Bob'),
    });
    assert.equal(res.status, 403);

    const row = fixture.db.prepare(
      "SELECT level, detail, target FROM logs WHERE action = 'applicant.apply' AND level = 'warn' ORDER BY id DESC LIMIT 1",
    ).get();
    assert.ok(row, 'the closed rejection must be logged');
    assert.match(row.detail, /closed/);
    assert.equal(row.target, 'bob@example.com');
  });
});

describe('users affiliation column', () => {
  const fixture = useTestApp(startAuth);
  it('PATCH /api/users/:id updates affiliation', async () => {
    const created = await (await fixture.client.post('/api/users', {
      body: { email: 'carol@example.com', role: 'official' },
      cookie: adminCookie,
    })).json();
    const res = await fixture.client.patch(`/api/users/${created.id}`, {
      body: { affiliation: '서울대 FSAE' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const users = await (await fixture.client.get('/api/users', { cookie: adminCookie })).json();
    assert.equal(users.find((u) => u.email === 'carol@example.com').affiliation, '서울대 FSAE');
  });

  it('POST /api/users/bulk accepts affiliation', async () => {
    const res = await fixture.client.post('/api/users/bulk', {
      body: { users: [{ email: 'dave@example.com', role: 'student', realname: 'Dave', phone: '010-7777-8888', affiliation: '연세대' }] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const users = await (await fixture.client.get('/api/users', { cookie: adminCookie })).json();
    assert.equal(users.find((u) => u.email === 'dave@example.com').affiliation, '연세대');
  });
});

describe('Account applications - edge cases', () => {
  const fixture = useTestApp(startAuth);
  before(() => openApplications(fixture.client));

  it('PATCH /api/apply returns 404 when no application exists', async () => {
    const res = await fixture.client.patch('/api/apply', {
      body: { realname: 'X', phone: '010-0000-0000', affiliation: 'Y' },
      cookie: applicantCookie('noapp@example.com', 'NoApp'),
    });
    assert.equal(res.status, 404);
  });

  it('PATCH /api/apply rejects missing fields (400)', async () => {
    const c = applicantCookie('edit-missing@example.com', 'EM');
    await fixture.client.post('/api/apply', { body: { realname: 'A', phone: '010-1111-1111', affiliation: 'B' }, cookie: c });
    const res = await fixture.client.patch('/api/apply', { body: { realname: '', phone: '010-1111-1111', affiliation: 'B' }, cookie: c });
    assert.equal(res.status, 400);
  });

  it('GET /api/apply/me rejects a malformed applicant cookie (401)', async () => {
    const res = await fixture.client.get('/api/apply/me', { cookie: 'fsk_applicant=not.a.valid.jwt' });
    assert.equal(res.status, 401);
  });

  it('POST /api/applications/approve rejects empty ids (400)', async () => {
    const res = await fixture.client.post('/api/applications/approve', { body: { ids: [], role: 'student' }, cookie: adminCookie });
    assert.equal(res.status, 400);
  });

  it('POST /api/applications/approve reports skipped for an already-registered email', async () => {
    fixture.db.prepare("INSERT OR IGNORE INTO applications (email, name, realname, phone, affiliation) VALUES ('admin@test.com', 'Admin', 'A', '010', 'X')").run();
    const app = fixture.db.prepare("SELECT id FROM applications WHERE email = 'admin@test.com'").get();
    const res = await fixture.client.post('/api/applications/approve', { body: { ids: [app.id], role: 'student' }, cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.added, 0);
    assert.equal(data.skipped, 1);
    assert.equal(fixture.db.prepare("SELECT 1 FROM applications WHERE email = 'admin@test.com'").get(), undefined);
  });

  it('DELETE /api/applications requires admin (401 without cookie)', async () => {
    const res = await fixture.client.delete('/api/applications', { body: { ids: [1] } });
    assert.equal(res.status, 401);
  });

  it('DELETE /api/applications rejects empty ids (400)', async () => {
    const res = await fixture.client.delete('/api/applications', { body: { ids: [] }, cookie: adminCookie });
    assert.equal(res.status, 400);
  });

  it('DELETE /api/applications removes selected applications without creating a user', async () => {
    fixture.db.prepare("INSERT OR IGNORE INTO applications (email, name, realname, phone, affiliation) VALUES ('del-app@example.com', 'Del', 'D', '010-0000-0000', 'Team')").run();
    const app = fixture.db.prepare("SELECT id FROM applications WHERE email = 'del-app@example.com'").get();
    const res = await fixture.client.delete('/api/applications', { body: { ids: [app.id] }, cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.deleted, 1);
    assert.equal(fixture.db.prepare("SELECT 1 FROM applications WHERE id = ?").get(app.id), undefined, 'application removed');
    assert.equal(fixture.db.prepare("SELECT 1 FROM users WHERE email = 'del-app@example.com'").get(), undefined, 'no user created');
  });
});
